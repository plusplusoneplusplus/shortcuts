import { afterEach, describe, expect, it } from 'vitest';
import { WorkItemListView, WorkItemService, createCocClient, createCocTransport, createWorkItemsFacade } from '../../../coc-api/src';
import { startContractHarness, type ContractHarness } from './server-harness';

// Work items are served only by WorkItemService; these flows run the
// dashboard's REST-shaped facade against a real server.
const facadeFor = (h: ContractHarness) => createWorkItemsFacade(createCocClient(WorkItemService, createCocTransport({ baseUrl: h.server.url })));
const rpcFor = (h: ContractHarness) => createCocClient(WorkItemService, createCocTransport({ baseUrl: h.server.url }));

describe('work items contract', () => {
  let harness: ContractHarness | undefined;

  afterEach(async () => {
    await harness?.close();
    harness = undefined;
  });

  it('creates, lists, updates, and deletes a work item', async () => {
    harness = await startContractHarness();
    const workspaceId = 'repo-a';
    const workItems = facadeFor(harness);

    const created = await workItems.createForOrigin(workspaceId, {
      title: 'Contract task',
      description: 'Created by contract test',
      priority: 'normal',
    });
    expect(created).toMatchObject({ title: 'Contract task', repoId: workspaceId });

    await expect(workItems.listForOrigin(workspaceId)).resolves.toMatchObject({
      total: 1,
      items: [expect.objectContaining({ id: created.id })],
    });

    await expect(workItems.updateForOrigin(workspaceId, created.id, { title: 'Updated contract task' }))
      .resolves.toMatchObject({ title: 'Updated contract task' });

    await expect(workItems.deleteForOrigin(workspaceId, created.id)).resolves.toBeUndefined();
  });

  it('uses origin-scoped core work items through the facade', async () => {
    harness = await startContractHarness();
    const workItems = facadeFor(harness);
    const originId = 'gh_contract_repo';

    const created = await workItems.createForOrigin(originId, {
      title: 'Origin contract task',
      description: 'Created by origin contract test',
      priority: 'normal',
      plan: { content: '# Initial plan', resolvedBy: 'user' },
    });
    expect(created).toMatchObject({ title: 'Origin contract task', repoId: originId });

    await expect(workItems.listForOrigin(originId)).resolves.toMatchObject({
      total: 1,
      items: [expect.objectContaining({ id: created.id, repoId: originId })],
    });
    await expect(workItems.getForOrigin(originId, created.id))
      .resolves.toMatchObject({ id: created.id, repoId: originId });

    await expect(workItems.updateForOrigin(originId, created.id, { title: 'Updated origin task' }))
      .resolves.toMatchObject({ title: 'Updated origin task' });

    await expect(workItems.pinForOrigin(originId, created.id, true))
      .resolves.toMatchObject({ id: created.id, pinnedAt: expect.any(String) });
    await expect(workItems.archiveForOrigin(originId, created.id, true))
      .resolves.toMatchObject({ id: created.id, archivedAt: expect.any(String) });

    await workItems.updateStatusForOrigin(originId, created.id, 'readyToExecute');
    await workItems.updateStatusForOrigin(originId, created.id, 'executing');
    await workItems.updateStatusForOrigin(originId, created.id, 'aiDone');
    await expect(workItems.requestChangesForOrigin(originId, created.id, {
      comments: ['Address the origin route review note'],
    })).resolves.toMatchObject({ newVersion: 2 });

    await expect(workItems.deleteForOrigin(originId, created.id)).resolves.toBeUndefined();
    await expect(workItems.listForOrigin(originId)).resolves.toMatchObject({ total: 0 });
  });

  it('reads disabled work item sync status through the facade', async () => {
    harness = await startContractHarness();
    const status = await rpcFor(harness).listWorkItems({ repoId: 'repo-a', view: WorkItemListView.SYNC_STATUS });
    await expect(Promise.resolve(status.syncStatus)).resolves.toMatchObject({
      enabled: false,
      disabled: true,
      disabledReason: 'sync-disabled',
      maxItems: 200,
      providers: [],
    });
  });

  it('handles plan versions, pin/archive, and review-change flow', async () => {
    harness = await startContractHarness();
    const originId = 'local_contract_plan';
    const workItems = facadeFor(harness);

    const created = await workItems.createForOrigin(originId, {
      title: 'Plan contract task',
      description: 'Created by contract test',
      priority: 'normal',
      plan: { content: '# Initial plan', resolvedBy: 'user' },
    });

    const replanned = await rpcFor(harness).updateWorkItem({
      originId, workItem: { id: created.id, plan: '# Updated plan' }, updateMask: { paths: ['plan'] },
    });
    expect(replanned.workItem?.details).toMatchObject({ plan: { version: 2, content: '# Updated plan' } });

    await expect(workItems.planVersionsForOrigin(originId, created.id)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ version: 2, content: '# Updated plan' })]),
    );
    await expect(workItems.getPlanVersionForOrigin(originId, created.id, 2))
      .resolves.toMatchObject({ version: 2, content: '# Updated plan' });

    await expect(workItems.pinForOrigin(originId, created.id, true))
      .resolves.toMatchObject({ id: created.id, pinnedAt: expect.any(String) });
    await expect(workItems.archiveForOrigin(originId, created.id, true))
      .resolves.toMatchObject({ id: created.id, archivedAt: expect.any(String) });

    await workItems.updateStatusForOrigin(originId, created.id, 'readyToExecute');
    await workItems.updateStatusForOrigin(originId, created.id, 'executing');
    await workItems.updateStatusForOrigin(originId, created.id, 'aiDone');

    await expect(workItems.requestChangesForOrigin(originId, created.id, {
      comments: ['Address the review note'],
    })).resolves.toMatchObject({
      newVersion: 3,
      plan: { version: 3 },
    });
    await expect(workItems.getForOrigin(originId, created.id))
      .resolves.toMatchObject({ status: 'readyToExecute', plan: { version: 3 } });
  });
});
