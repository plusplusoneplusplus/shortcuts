import { describe, expect, it } from 'vitest';
import { GitClient } from '../../src';
import { createMockAdapter } from './helpers';

describe('GitClient', () => {
  it('requests a strict manual working-tree status read', async () => {
    const adapter = createMockAdapter({});
    await new GitClient(adapter).getWorkingTreeChanges('repo/a', { refresh: true });
    expect(adapter.calls).toEqual([
      { path: '/workspaces/repo%2Fa/git/changes', options: { query: { refresh: true } } },
    ]);
  });

  it('requests one file history page with the path as a query value', async () => {
    const adapter = createMockAdapter({});
    await new GitClient(adapter).listFileHistory('repo/a', 'src/app file.ts', { limit: 50, skip: 100 });
    expect(adapter.calls).toEqual([
      { path: '/workspaces/repo%2Fa/git/file-history', options: { query: { path: 'src/app file.ts', limit: 50, skip: 100 } } },
    ]);
  });

  it('requests one file blame with the path as a query value', async () => {
    const adapter = createMockAdapter({});
    await new GitClient(adapter).getFileBlame('repo/a', 'src/app file.ts');
    expect(adapter.calls).toEqual([
      { path: '/workspaces/repo%2Fa/git/file-blame', options: { query: { path: 'src/app file.ts' } } },
    ]);
  });

  it('calls commit and branch-range routes with encoded workspace and ref segments', async () => {
    const adapter = createMockAdapter({});
    const client = new GitClient(adapter);

    await client.listCommits('repo/a', { limit: 50, skip: 2, refresh: true, search: 'fix app' });
    await client.getCommit('repo/a', 'abc/123');
    await client.listCommitFiles('repo/a', 'abc/123');
    await client.getCommitDiff('repo/a', 'abc/123');
    await client.getCommitFileDiff('repo/a', 'abc/123', 'src/app file.ts', { full: true });
    await client.getCommitFileContent('repo/a', 'abc/123', 'src/app file.ts');
    await client.getBranchRange('repo/a', { refresh: true });
    await client.listBranchRangeFiles('repo/a');
    await client.getBranchRangeDiff('repo/a');
    await client.getBranchRangeFileDiff('repo/a', 'src/branch file.ts', { full: true });
    await client.listBranches('repo/a', { type: 'local', limit: 50, offset: 10, search: 'feature/a' });
    await client.getWorkingTreeFileDiff('repo/a', 'src/work tree.ts', { stage: 'unstaged', full: true });
    await client.getCommitChatBinding('repo/a', 'abc123');
    await client.startFreshCommitChat('repo/a', 'abc123');
    await client.rebindCommitChatBinding('repo/a', 'abc123', 'def456');

    expect(adapter.calls.map(c => c.path)).toEqual([
      '/workspaces/repo%2Fa/git/commits',
      '/workspaces/repo%2Fa/git/commits/abc%2F123',
      '/workspaces/repo%2Fa/git/commits/abc%2F123/files',
      '/workspaces/repo%2Fa/git/commits/abc%2F123/diff',
      '/workspaces/repo%2Fa/git/commits/abc%2F123/files/src%2Fapp%20file.ts/diff',
      '/workspaces/repo%2Fa/git/commits/abc%2F123/files/src%2Fapp%20file.ts/content',
      '/workspaces/repo%2Fa/git/branch-range',
      '/workspaces/repo%2Fa/git/branch-range/files',
      '/workspaces/repo%2Fa/git/branch-range/diff',
      '/workspaces/repo%2Fa/git/branch-range/files/src%2Fbranch%20file.ts/diff',
      '/workspaces/repo%2Fa/git/branches',
      '/workspaces/repo%2Fa/git/changes/files/src%2Fwork%20tree.ts/diff',
      '/workspaces/repo%2Fa/commit-chat-bindings/abc123',
      '/workspaces/repo%2Fa/commit-chat-bindings/abc123/fresh',
      '/workspaces/repo%2Fa/commit-chat-bindings/rebind',
    ]);
    expect(adapter.calls[0].options?.query).toEqual({
      limit: 50,
      skip: 2,
      refresh: true,
      search: 'fix app',
    });
    expect(adapter.calls[4].options?.query).toEqual({ full: true });
    expect(adapter.calls[6].options?.query).toEqual({ refresh: true, base: undefined });
    expect(adapter.calls[9].options?.query).toEqual({ full: true, base: undefined });
    expect(adapter.calls[10].options?.query).toEqual({
      type: 'local',
      limit: 50,
      offset: 10,
      search: 'feature/a',
    });
    expect(adapter.calls[11].options?.query).toEqual({ stage: 'unstaged', full: true });
    expect(adapter.calls[13].options).toMatchObject({ method: 'POST', body: {} });
    expect(adapter.calls[14].options).toMatchObject({ method: 'POST', body: { oldHash: 'abc123', newHash: 'def456' } });
  });

  it('serializes the branch-range base mode on every branch-range route', async () => {
    const adapter = createMockAdapter({});
    const client = new GitClient(adapter);

    await client.getBranchRange('repo/a', { base: 'upstream' });
    await client.listBranchRangeFiles('repo/a', { base: 'upstream' });
    await client.getBranchRangeDiff('repo/a', { base: 'upstream' });
    await client.getBranchRangeFileDiff('repo/a', 'src/a.ts', { base: 'upstream', full: true });

    expect(adapter.calls[0].options?.query).toEqual({ refresh: undefined, base: 'upstream' });
    expect(adapter.calls[1].options?.query).toEqual({ refresh: undefined, base: 'upstream' });
    expect(adapter.calls[2].options?.query).toEqual({ refresh: undefined, base: 'upstream' });
    expect(adapter.calls[3].options?.query).toEqual({ full: true, base: 'upstream' });
  });

  it('routes worktree list/cleanup under /workspaces/:id/worktrees (not /git/) with encoded ids', async () => {
    const adapter = createMockAdapter({ worktrees: [] });
    const client = new GitClient(adapter);

    await client.listWorktrees('repo/a');
    await client.cleanupWorktree('repo/a', 'wt/1 space');

    expect(adapter.calls.map(c => c.path)).toEqual([
      '/workspaces/repo%2Fa/worktrees',
      '/workspaces/repo%2Fa/worktrees/wt%2F1%20space/cleanup',
    ]);
    // List is a GET (no method); cleanup is a POST with no body.
    expect(adapter.calls[0].options?.method).toBeUndefined();
    expect(adapter.calls[1].options).toMatchObject({ method: 'POST' });
  });

  it('exposes the commit diff route for cache-based SPA consumers', () => {
    const adapter = createMockAdapter({});
    const client = new GitClient(adapter);

    expect(client.commitDiffPath('repo/a space/%', 'abc/123')).toBe(
      '/workspaces/repo%2Fa%20space%2F%25/git/commits/abc%2F123/diff',
    );
    expect(client.commitFileDiffPath('repo/a space/%', 'abc/123', 'src/a file.ts')).toBe(
      '/workspaces/repo%2Fa%20space%2F%25/git/commits/abc%2F123/files/src%2Fa%20file.ts/diff',
    );
    expect(client.branchRangeFileDiffPath('repo/a space/%', 'src/a file.ts')).toBe(
      '/workspaces/repo%2Fa%20space%2F%25/git/branch-range/files/src%2Fa%20file.ts/diff',
    );
  });

  it('posts startFreshCommitChat to the workspace-scoped fresh endpoint', async () => {
    const response = { commitHash: 'abc/123', archivedTaskId: 'task-existing' };
    const adapter = createMockAdapter(response);
    const client = new GitClient(adapter);

    await expect(client.startFreshCommitChat('repo/a', 'abc/123')).resolves.toBe(response);

    expect(adapter.calls).toEqual([
      {
        path: '/workspaces/repo%2Fa/commit-chat-bindings/abc%2F123/fresh',
        options: { method: 'POST', body: {} },
      },
    ]);
  });

  it('calls repo-state, operation, patch, reorder and change-list routes with typed request bodies', async () => {
    const adapter = createMockAdapter({});
    const client = new GitClient(adapter);

    await client.getRepoState('repo/a');
    await client.getLatestOperation('repo/a', { op: 'pull' });
    await client.getOperation('repo/a', 'pull/job 1');
    await client.exportCommitPatch('repo/a', 'def456');
    await client.exportCommitPatches('repo/a', ['abc123', 'def456']);
    await client.applyCommitPatch('repo/a', {
      patch: { format: 'format-patch', body: 'From abc123 Mon Sep 17 00:00:00 2001\n' },
      stashAndContinue: true,
      sourceWorkspace: { id: 'source/ws', name: 'Source Repo' },
      sourceCommit: { hash: 'def456', subject: 'Fix app' },
      normalizedSourceRemoteUrl: 'https://example.com/org/repo.git',
    });
    await client.rebaseReorder('repo/a', ['abc123', 'def456']);
    await client.getWorkingTreeChanges('repo/a');

    expect(adapter.calls.map(c => c.path)).toEqual([
      '/workspaces/repo%2Fa/git/repo-state',
      '/workspaces/repo%2Fa/git/ops/latest',
      '/workspaces/repo%2Fa/git/ops/pull%2Fjob%201',
      '/workspaces/repo%2Fa/git/patch/export',
      '/workspaces/repo%2Fa/git/patch/export',
      '/workspaces/repo%2Fa/git/patch/apply',
      '/workspaces/repo%2Fa/git/rebase-reorder',
      '/workspaces/repo%2Fa/git/changes',
    ]);
    expect(adapter.calls[1].options?.query).toEqual({ op: 'pull' });
    expect(adapter.calls[3].options).toMatchObject({ method: 'POST', body: { hash: 'def456' } });
    expect(adapter.calls[4].options).toMatchObject({ method: 'POST', body: { hashes: ['abc123', 'def456'] } });
    expect(adapter.calls[5].options).toMatchObject({
      method: 'POST',
      body: {
        patch: { format: 'format-patch', body: 'From abc123 Mon Sep 17 00:00:00 2001\n' },
        stashAndContinue: true,
        sourceWorkspace: { id: 'source/ws', name: 'Source Repo' },
        sourceCommit: { hash: 'def456', subject: 'Fix app' },
        normalizedSourceRemoteUrl: 'https://example.com/org/repo.git',
      },
    });
    expect(adapter.calls[6].options).toMatchObject({ method: 'POST', body: { commits: ['abc123', 'def456'] } });
  });

  it('posts AI commit-message generation requests', async () => {
    const adapter = createMockAdapter({});
    const client = new GitClient(adapter);

    await client.generateCommitMessage('repo/a');
    await client.generateCommitMessage('repo/a', { model: 'gpt-x' });

    expect(adapter.calls.map(c => c.path)).toEqual([
      '/workspaces/repo%2Fa/git/commit-message/generate',
      '/workspaces/repo%2Fa/git/commit-message/generate',
    ]);
    expect(adapter.calls[0].options).toMatchObject({ method: 'POST', body: {} });
    expect(adapter.calls[1].options).toMatchObject({ method: 'POST', body: { model: 'gpt-x' } });
  });

  it('calls commit-chat routes with encoded identifiers', async () => {
    const adapter = createMockAdapter({});
    const client = new GitClient(adapter);

    await client.listCommitChatBindings('repo/a');
    await client.createCommitChatBinding('repo/a', 'abc123', 'task/1');
    await client.deleteCommitChatBinding('repo/a', 'abc123');
    await client.startFreshCommitChat('repo/a', 'abc123');

    expect(adapter.calls.map(c => c.path)).toEqual([
      '/workspaces/repo%2Fa/commit-chat-bindings',
      '/workspaces/repo%2Fa/commit-chat-bindings',
      '/workspaces/repo%2Fa/commit-chat-bindings/abc123',
      '/workspaces/repo%2Fa/commit-chat-bindings/abc123/fresh',
    ]);
    expect(adapter.calls[1].options).toMatchObject({ method: 'POST', body: { commitHash: 'abc123', taskId: 'task/1' } });
    expect(adapter.calls[3].options).toMatchObject({ method: 'POST', body: {} });
  });

});
