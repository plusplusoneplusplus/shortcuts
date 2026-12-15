import { afterEach, describe, expect, it } from 'vitest';
import { CocApiError } from '../../src';
import { startContractHarness, type ContractHarness } from './server-harness';

describe('workspace encoding contract', () => {
  let harness: ContractHarness | undefined;

  afterEach(async () => {
    await harness?.close();
    harness = undefined;
  });

  it('keeps slashes inside encoded workspace IDs as one route segment', async () => {
    harness = await startContractHarness();
    const workspaceId = 'repo/a';

    // The route matched (a 404 about the workspace, not an unknown route), so
    // the encoded slash stayed inside one path segment.
    await expect(harness.client.workspaces.update(workspaceId, { name: 'Renamed' })).rejects.toSatisfy((error: unknown) => (
      error instanceof CocApiError
      && error.status === 404
      && error.message.includes('Workspace')
    ));
  });
});
