/**
 * Project file links name a path on the server that owns the project. They
 * route to that server's project, never to a local file of the same name.
 */
import { describe, expect, it } from 'vitest';
import {
    isSafeProjectFileRelativePath,
    projectFileGroups,
    projectFileTabInput,
    routeProjectFileLink,
    type ProjectFileGroup,
} from '../../../src/react/shared/project-files/projectFileLinks';

const arm: ProjectFileGroup = {
    id: 'group-coc', rootPath: '/home/u/.coc/repos/group-coc', selectionId: 'remote:arm:group-coc',
    remote: true, serverId: 'arm', serverIdentity: 'id-arm', serverLabel: 'ubuntu-arm',
};
const x64: ProjectFileGroup = { ...arm, selectionId: 'remote:x64:group-coc', serverId: 'x64', serverIdentity: 'id-x64', serverLabel: 'ubuntu-x64' };
const mac: ProjectFileGroup = { id: 'group-coc', rootPath: '/Users/me/.coc/repos/group-coc', selectionId: 'group-coc', remote: false };
const REPORT = '/home/u/.coc/repos/group-coc/files/reports/dictation cleanup.md';
const local = { localRoots: ['/Users/me/.coc/repos/group-coc', '/Users/me/src/app'], localServerIdentity: 'id-mac' };

describe('routeProjectFileLink', () => {
    it('routes a remote project report from a local chat to its one owning server', () => {
        expect(routeProjectFileLink(REPORT, [mac, arm], local)).toEqual({
            kind: 'project-file', group: arm, relativePath: 'reports/dictation cleanup.md', absolutePath: REPORT,
        });
    });

    it('uses the attributed server, even when another server has the same path', () => {
        const route = routeProjectFileLink(REPORT, [mac, arm, x64], { ...local, serverIdentity: 'id-x64' });
        expect(route).toMatchObject({ kind: 'project-file', group: x64 });
    });

    it('refuses an unattributed path two servers could own', () => {
        expect(routeProjectFileLink(REPORT, [arm, x64], local)).toMatchObject({ kind: 'error', message: expect.stringContaining('More than one server') });
    });

    it('never falls back to a local same-named file for a remote attribution', () => {
        const sameLocal: ProjectFileGroup = { ...mac, rootPath: arm.rootPath };
        expect(routeProjectFileLink(REPORT, [sameLocal], { ...local, localRoots: [arm.rootPath], serverIdentity: 'id-arm' }))
            .toMatchObject({ kind: 'error' });
    });

    it('keeps local paths and local attributions on the normal local flow', () => {
        expect(routeProjectFileLink('/Users/me/.coc/repos/group-coc/files/a.md', [mac, arm], local)).toBeNull();
        expect(routeProjectFileLink('/Users/me/src/app/x.ts', [mac, arm], local)).toBeNull();
        expect(routeProjectFileLink(REPORT, [mac, arm], { ...local, serverIdentity: 'id-mac' })).toBeNull();
        expect(routeProjectFileLink('docs/a.md', [arm], local)).toBeNull();
    });

    it('scopes a remote chat to its own server only', () => {
        expect(routeProjectFileLink(REPORT, [arm, x64], { ...local, ownerSelectionId: 'remote:x64:sandbox-1' }))
            .toMatchObject({ kind: 'project-file', group: x64 });
        expect(routeProjectFileLink('/home/u/other/x.md', [arm], { ...local, ownerSelectionId: 'remote:arm:sandbox-1' })).toBeNull();
    });

    it('rejects traversal, the folder itself and paths beside it', () => {
        expect(routeProjectFileLink('/home/u/.coc/repos/group-coc/files/../group.json', [arm], local)).toBeNull();
        expect(routeProjectFileLink('/home/u/.coc/repos/group-coc/files', [arm], local)).toBeNull();
        expect(routeProjectFileLink('/home/u/.coc/repos/group-coc/notes/a.md', [arm], local)).toBeNull();
        expect(routeProjectFileLink('/home/u/.coc/repos/group-coc/files-old/a.md', [arm], local)).toBeNull();
        expect(isSafeProjectFileRelativePath('a//b')).toBe(false);
        expect(isSafeProjectFileRelativePath('a/./b')).toBe(false);
        expect(isSafeProjectFileRelativePath('a\\b')).toBe(false);
        expect(isSafeProjectFileRelativePath('reports/a b.md')).toBe(true);
    });

    it('reports an offline owner', () => {
        expect(routeProjectFileLink(REPORT, [{ ...arm, offline: true }], local))
            .toMatchObject({ kind: 'error', message: expect.stringContaining('ubuntu-arm, which is offline') });
    });

    it('matches Windows roots without case or slash differences', () => {
        const win: ProjectFileGroup = { ...arm, rootPath: 'C:\\Users\\Me\\.coc\\repos\\group-coc' };
        expect(routeProjectFileLink('c:/users/me/.coc/repos/group-coc/files/R.md', [win], { localRoots: [] }))
            .toMatchObject({ kind: 'project-file', relativePath: 'R.md' });
    });
});

describe('projectFileGroups and projectFileTabInput', () => {
    it('keeps local and remote projects apart and skips repos', () => {
        const groups = projectFileGroups(
            [{ id: 'group-coc', rootPath: mac.rootPath }, { id: 'ws-1', rootPath: '/repo' }],
            [{ id: 'group-coc', name: 'CoC', rootPath: arm.rootPath, baseUrl: 'http://h',
                remote: { baseUrl: 'http://h', serverId: 'arm', serverIdentity: 'id-arm', serverLabel: 'ubuntu-arm',
                    cloneKey: 'remote:arm:group-coc', offline: false, connection: 'online', queue: 'idle' } } as any],
        );
        expect(groups).toEqual([mac, { ...arm, offline: false }]);
    });

    it('builds a read-only preview tab on the owning clone with the line range', () => {
        const route = routeProjectFileLink(REPORT, [arm], local);
        if (route?.kind !== 'project-file') throw new Error('expected a route');
        expect(projectFileTabInput(route, 'chat-1', 4, 9)).toEqual({
            kind: 'file', ownerWorkspaceId: 'group-coc', ownerRoutingRef: 'remote:arm:group-coc', chatId: 'chat-1',
            resourceId: `__workspace_preview__:${REPORT}`, label: 'dictation cleanup.md', repoLabel: 'ubuntu-arm', line: 4, endLine: 9,
        });
    });
});
