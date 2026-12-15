import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/features/notes/notesGit');
import type { CocClient } from '../../../src/react/api/coc-client';
import { notesGit } from '../../../src/react/features/notes/notesGit';

function connectResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const bodyText = (body: unknown) => typeof body === 'string' ? body : body ? new TextDecoder().decode(body as Uint8Array) : '{}';

function clientAt(baseUrl: string, fetchMock: ReturnType<typeof vi.fn>): CocClient {
    return { options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
}

const calls = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([url, init]) => [String(url).replace(/^.*\/rpc\/coc\.v1\.GitService\//, ''), JSON.parse(bodyText(init?.body))]);

describe('notesGit over GitService with notes: true', () => {
    it('maps status, log and diff onto the old notes-git answers', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(connectResponse({
                branch: 'main', upstream: 'origin/main', ahead: 1,
                changes: [
                    { path: 'a.md', stage: 'CHANGE_STAGE_STAGED', status: 'FILE_STATUS_MODIFIED' },
                    { path: 'b.md', stage: 'CHANGE_STAGE_UNTRACKED', status: 'FILE_STATUS_UNTRACKED' },
                ],
            }))
            .mockResolvedValueOnce(connectResponse({ uninitialized: true }))
            .mockResolvedValueOnce(connectResponse({ commits: [{ sha: 'abc123', shortSha: 'abc', subject: 'Notes', committedAt: '2026-01-02T03:04:05Z', filesChanged: 2 }] }))
            .mockResolvedValueOnce(connectResponse({ files: [{ path: 'a.md', status: 'FILE_STATUS_ADDED', diff: '+x' }] }));
        const git = notesGit(clientAt('https://remote.test', fetchMock));

        expect(await git.getGitStatus('ws-1')).toEqual({
            initialized: true, branch: 'main', clean: false, staged: ['a.md'], unstaged: [], untracked: ['b.md'],
            totalChanges: 2, hasUpstream: true, ahead: 1, behind: 0,
        });
        expect(await git.getGitStatus('ws-1')).toMatchObject({ initialized: false, clean: true, hasUpstream: false, ahead: null, behind: null });
        expect(await git.getGitLog('ws-1', { limit: 10, offset: 5 })).toEqual({
            entries: [{ hash: 'abc123', shortHash: 'abc', message: 'Notes', date: '2026-01-02T03:04:05.000Z', filesChanged: 2 }], limit: 10, offset: 5,
        });
        expect(await git.getGitDiff('ws-1', 'abc123')).toEqual({ files: [{ path: 'a.md', status: 'A', diff: '+x' }] });

        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.GitService/GetStatus');
        expect(calls(fetchMock)).toEqual([
            ['GetStatus', { repoId: 'ws-1', notes: true }],
            ['GetStatus', { repoId: 'ws-1', notes: true }],
            ['ListCommits', { repoId: 'ws-1', notes: true, pageSize: 10, pageToken: '5' }],
            ['Diff', { repoId: 'ws-1', notes: true, commitSha: 'abc123' }],
        ]);
    });

    it('runs init, deinit, sync, reset, commit, checkpoints and restore as notes Run ops', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(connectResponse({ success: true }))
            .mockResolvedValueOnce(connectResponse({ success: true }))
            .mockResolvedValueOnce(connectResponse({ success: true, branch: 'main', committed: true, pushed: true }))
            .mockResolvedValueOnce(connectResponse({ success: true, branch: 'main' }))
            .mockResolvedValueOnce(connectResponse({ success: true, committed: true, sha: 'c0ffee', message: 'msg' }))
            .mockResolvedValueOnce(connectResponse({ success: true }))
            .mockResolvedValueOnce(connectResponse({ success: true, committed: true, sha: 'beef', message: '[v] Draft' }))
            .mockResolvedValueOnce(connectResponse({ success: true, mtimeMs: 42 }));
        const git = notesGit(clientAt('', fetchMock));

        expect(await git.initializeGit('ws-1')).toEqual({ initialized: true });
        expect(await git.deinitializeGit('ws-1')).toEqual({ deinitialized: true });
        expect(await git.syncGit('ws-1')).toEqual({ synced: true, branch: 'main', committed: true, pulled: false, pushed: true });
        expect(await git.resetFromOrigin('ws-1')).toEqual({ reset: true, branch: 'main' });
        expect(await git.commitGit('ws-1', 'msg')).toEqual({ committed: true, hash: 'c0ffee', message: 'msg' });
        expect(await git.commitGit('ws-1')).toEqual({ committed: false });
        expect(await git.saveCheckpoint('ws-1', 'n.md', '  Draft ')).toEqual({ hash: 'beef', message: '[v] Draft' });
        expect(await git.restoreVersion('ws-1', 'n.md', 'abcd')).toEqual({ mtime: 42 });

        expect(calls(fetchMock)).toEqual([
            ['Run', { repoId: 'ws-1', notes: true, init: {} }],
            ['Run', { repoId: 'ws-1', notes: true, deinit: {} }],
            ['Run', { repoId: 'ws-1', notes: true, sync: {} }],
            ['Run', { repoId: 'ws-1', notes: true, resetFromOrigin: {} }],
            ['Run', { repoId: 'ws-1', notes: true, commit: { message: 'msg' } }],
            ['Run', { repoId: 'ws-1', notes: true, commit: {} }],
            ['Run', { repoId: 'ws-1', notes: true, commit: { message: '[v] Draft', paths: ['n.md'] } }],
            ['Run', { repoId: 'ws-1', notes: true, restoreFile: { path: 'n.md', sha: 'abcd' } }],
        ]);
    });

    it('reads file history and old revisions', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(connectResponse({ commits: [{ sha: 'abc', shortSha: 'ab', subject: '[v] Draft', checkpoint: true }] }))
            .mockResolvedValueOnce(connectResponse({ head: { content: 'v1' } }));
        const git = notesGit(clientAt('', fetchMock));

        expect(await git.getFileLog('ws-1', 'n.md', 25)).toEqual({
            entries: [{ hash: 'abc', shortHash: 'ab', message: '[v] Draft', date: '', isNamedCheckpoint: true }], path: 'n.md', limit: 25,
        });
        expect(await git.getFileContentAtRevision('ws-1', 'abc', 'n.md')).toEqual({ content: 'v1', hash: 'abc', path: 'n.md' });
        expect(calls(fetchMock)).toEqual([
            ['ListCommits', { repoId: 'ws-1', notes: true, path: 'n.md', pageSize: 25 }],
            ['Diff', { repoId: 'ws-1', notes: true, sides: true, path: 'n.md', commitSha: 'abc' }],
        ]);
    });

    it('rejects bad checkpoint names locally and turns Connect errors into plain errors', async () => {
        const fetchMock = vi.fn().mockResolvedValue(connectResponse({ code: 'failed_precondition', message: 'Notes git repository is not initialized' }, 412));
        const git = notesGit(clientAt('', fetchMock));

        await expect(git.saveCheckpoint('ws-1', 'n.md', '   ')).rejects.toThrow('Checkpoint name is required');
        await expect(git.saveCheckpoint('ws-1', 'n.md', 'x'.repeat(201))).rejects.toThrow('at most 200');
        expect(fetchMock).not.toHaveBeenCalled();
        await expect(git.commitGit('ws-1', 'msg')).rejects.toThrow('Notes git repository is not initialized');
    });
});
