import { describe, expect, it } from 'vitest';
import { ExplorerClient } from '../../src';
import { createMockAdapter } from './helpers';

describe('ExplorerClient', () => {
  it('calls the repo list, group search and reveal endpoints with typed query options', async () => {
    const adapter = createMockAdapter({ entries: [], files: [], results: [], truncated: false, success: true });
    const client = new ExplorerClient(adapter);

    await client.listRepos();
    await client.searchRepoGroupFiles('group/a', 'main ts', { limit: 75, showIgnored: true });
    await client.reveal('repo/a', 'src/main.ts');
    await client.readTrustedBlob('C:\\trusted\\plan.md');

    expect(adapter.calls).toMatchObject([
      { path: '/repos' },
      {
        path: '/repo-groups/group%2Fa/search',
        options: { query: { q: 'main ts', limit: 75, showIgnored: true } },
      },
      { path: '/repos/repo%2Fa/reveal', options: { query: { path: 'src/main.ts' } } },
      { path: '/fs/blob', options: { query: { path: 'C:\\trusted\\plan.md' } } },
    ]);
  });

  it('sends a repo-group content search to the group route with the tracked scope', async () => {
    const adapter = createMockAdapter({
      status: 'partial',
      members: [],
      failures: [],
      truncated: false,
      totalMatches: 0,
      limit: 500,
      memberCount: 2,
      searchableMemberCount: 1,
      searchedMemberCount: 1,
      unavailableMemberCount: 0,
      failedMemberCount: 1,
    });
    const client = new ExplorerClient(adapter);
    const signal = new AbortController().signal;

    await client.searchRepoGroupContent('group/a', 'needle', {
      fileScope: 'tracked',
      includeUntracked: true,
      caseSensitive: true,
      include: ['*.ts'],
      exclude: ['dist/**'],
      limit: 500,
      signal,
    });

    expect(adapter.calls).toMatchObject([
      {
        path: '/repo-groups/group%2Fa/search/content',
        options: {
          query: {
            q: 'needle',
            fileScope: 'tracked',
            includeUntracked: true,
            caseSensitive: true,
            include: ['*.ts'],
            exclude: ['dist/**'],
            limit: 500,
          },
          signal,
        },
      },
    ]);
  });

  it('posts a replace with the matched spans and every mode defaulted', async () => {
    const adapter = createMockAdapter({ replacedMatches: 1, replacedFiles: 1, skipped: [] });
    const client = new ExplorerClient(adapter);
    const files = [{ path: 'src/a.ts', targets: [{ line: 3, text: 'const needle = 1;', startColumn: 6, endColumn: 12 }] }];

    await client.replaceContent('repo/a', 'needle', 'pin', files, { regex: true, preserveCase: true });

    expect(adapter.calls).toMatchObject([
      {
        path: '/repos/repo%2Fa/search/replace',
        options: {
          method: 'POST',
          body: {
            query: 'needle',
            replacement: 'pin',
            files,
            caseSensitive: false,
            wholeWord: false,
            regex: true,
            preserveCase: true,
          },
        },
      },
    ]);
  });

  it('forwards an abort signal for group search', async () => {
    const adapter = createMockAdapter({ status: 'complete', results: [] });
    const client = new ExplorerClient(adapter);
    const controller = new AbortController();

    await client.searchRepoGroupFiles('group-a', 'needle', { signal: controller.signal });

    expect(adapter.calls[0]).toMatchObject({
      path: '/repo-groups/group-a/search',
      options: {
        query: { q: 'needle', limit: undefined, showIgnored: undefined },
        signal: controller.signal,
      },
    });
  });
});
