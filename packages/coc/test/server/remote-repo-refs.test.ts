import { describe, it, expect, vi } from 'vitest';
import {
    appendRemoteRepoRefs,
    extractRemoteRepoHandles,
    remoteServerSlug,
    resolveRemoteRepoRefsBlock,
} from '../../src/server/workspaces/remote-repo-refs';
import type { WorkspaceDirectoryEntry } from '../../src/server/servers/workspace-directory';

function directoryOf(entries: WorkspaceDirectoryEntry[]) {
    return { list: vi.fn(async () => ({ entries, servers: [] })) };
}

const remoteRepo = (name: string, server: string, id: string, online = true): WorkspaceDirectoryEntry => ({
    id, name, type: 'repo', server, serverKind: 'devtunnel', online,
});

describe('remoteServerSlug', () => {
    it('lower-cases and collapses characters outside the handle set', () => {
        expect(remoteServerSlug('Work Mac (Tunnel)')).toBe('work-mac-tunnel');
        expect(remoteServerSlug('build.box_2')).toBe('build.box_2');
        expect(remoteServerSlug('  ')).toBe('server');
    });
});

describe('extractRemoteRepoHandles', () => {
    it('finds handles at the start, after whitespace, and before punctuation', () => {
        expect(extractRemoteRepoHandles('#api@work-mac fix it, and check #web@lab.')).toEqual([
            { repo: 'api', server: 'work-mac' },
            { repo: 'web', server: 'lab' },
        ]);
    });

    it('ignores plain #repo mentions, emails and mid-word hashes', () => {
        expect(extractRemoteRepoHandles('#api look at a@b.com and issue#x@y')).toEqual([]);
    });

    it('dedupes case-insensitively', () => {
        expect(extractRemoteRepoHandles('#Api@Lab then #api@lab')).toEqual([{ repo: 'Api', server: 'Lab' }]);
    });
});

describe('resolveRemoteRepoRefsBlock', () => {
    it('does not list the directory when the prompt has no handle', async () => {
        const dir = directoryOf([]);
        expect(await resolveRemoteRepoRefsBlock(dir, 'hello #api')).toBeUndefined();
        expect(dir.list).not.toHaveBeenCalled();
    });

    it('returns undefined without a directory', async () => {
        expect(await resolveRemoteRepoRefsBlock(undefined, '#api@lab')).toBeUndefined();
    });

    it('lists matched remote repos with their clone-key workspace ids', async () => {
        const dir = directoryOf([
            { id: 'ws-local', name: 'api', type: 'repo', server: 'local', serverKind: 'local', online: true },
            remoteRepo('api', 'Work Mac', 'remote:s1:ws-a'),
            remoteRepo('web', 'Lab', 'remote:s2:ws-w', false),
        ]);
        const block = await resolveRemoteRepoRefsBlock(dir, 'compare #API@work-mac with #web@lab');
        expect(block).toMatch(/^<remote_repo_refs>\n/);
        expect(block).toContain('- #API@work-mac: repo "api" on remote server "Work Mac" [workspace_id=remote:s1:ws-a]');
        expect(block).toContain('- #web@lab: repo "web" on remote server "Lab" [workspace_id=remote:s2:ws-w] (server offline)');
        expect(block).toContain('send_to_conversation');
        expect(block).not.toContain('ws-local');
    });

    it('skips handles that match nothing, and groups', async () => {
        const dir = directoryOf([
            { id: 'remote:s1:group-x', name: 'x', type: 'group', server: 'lab', serverKind: 'ssh', online: true },
        ]);
        expect(await resolveRemoteRepoRefsBlock(dir, '#x@lab #nope@lab')).toBeUndefined();
    });

    it('swallows directory failures', async () => {
        const dir = { list: vi.fn(async () => { throw new Error('boom'); }) };
        expect(await resolveRemoteRepoRefsBlock(dir, '#api@lab')).toBeUndefined();
    });
});

describe('appendRemoteRepoRefs', () => {
    it('appends after a blank line, identity without a block', () => {
        expect(appendRemoteRepoRefs('hi', undefined)).toBe('hi');
        expect(appendRemoteRepoRefs('hi', '<b/>')).toBe('hi\n\n<b/>');
    });
});
