import { describe, expect, it } from 'vitest';
import { ExplorerClient } from '../../src';
import { createMockAdapter } from './helpers';

describe('ExplorerClient', () => {
  it('calls the repo list and reveal endpoints with typed query options', async () => {
    const adapter = createMockAdapter({ entries: [], files: [], results: [], truncated: false, success: true });
    const client = new ExplorerClient(adapter);

    await client.listRepos();
    await client.reveal('repo/a', 'src/main.ts');
    await client.readTrustedBlob('C:\\trusted\\plan.md');

    expect(adapter.calls).toMatchObject([
      { path: '/repos' },
      { path: '/repos/repo%2Fa/reveal', options: { query: { path: 'src/main.ts' } } },
      { path: '/fs/blob', options: { query: { path: 'C:\\trusted\\plan.md' } } },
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
});
