import { expect, it, vi } from 'vitest';

vi.mock('@plusplusoneplusplus/coc-native', () => ({
    loadNativeGit: () => { throw new Error('Missing/stale addon; npm run build:native -w packages/coc-native'); },
}));

// Production ADO patch construction must expose the same required-native failure.
import { AdoPullRequestsAdapter } from '../../src/ado/ado-pull-requests-adapter';
import type { AdoPullRequestsService } from '../../src/ado/pull-requests-service';

it('ADO rejects missing native construction before authenticated transport', async () => {
    const getPullRequestIterations = vi.fn();
    const adapter = new AdoPullRequestsAdapter({ getPullRequestIterations } as unknown as AdoPullRequestsService);
    await expect(adapter.getDiff('remote-repo', 42)).rejects.toThrow('npm run build:native');
    expect(getPullRequestIterations).not.toHaveBeenCalled();
});
